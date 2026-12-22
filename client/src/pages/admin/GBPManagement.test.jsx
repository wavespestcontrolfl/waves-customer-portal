// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import GBPManagement, { plainGbpValue } from "./GBPManagement";

const response = (body, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );

const location = (id, name, gbp = {}) => ({
  id,
  name,
  hasCredentials: true,
  pendingUpdates: 0,
  gbp: { business_name: name, special_hours: [], ...gbp },
});
const PENDING = {
  id: "upd-1",
  location_id: "sarasota",
  field_name: "business_name",
  old_value: "Fixture Old Name",
  new_value: "Fixture New Name",
  source: "places",
  status: "pending",
  detected_at: "2026-05-29T23:36:25.000Z",
};
const APPROVED = { ...PENDING, id: "upd-2", status: "approved" };

let routes;
let calls;
beforeEach(() => {
  calls = [];
  routes = {
    "GET /admin/gbp/locations": () =>
      response({
        locations: [
          location("sarasota", "Fixture Sarasota"),
          location("bradenton", "Fixture Bradenton"),
        ],
      }),
    "GET /admin/gbp/updates": (url) =>
      response({ updates: url.includes("status=approved") ? [APPROVED] : [PENDING] }),
    "GET /admin/gbp/notifications": () =>
      response({ preferences: { frequency: "weekly", field_filters: [], enabled: true } }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((url, opts = {}) => {
      const path = String(url).replace(/^\/api/, "");
      const method = (opts.method || "GET").toUpperCase();
      calls.push({ method, path, body: opts.body ? JSON.parse(opts.body) : null });
      const key = `${method} ${path.split("?")[0]}`;
      const exact = routes[key];
      const pattern = Object.entries(routes).find(
        ([k]) => k.includes(":id") && new RegExp(`^${k.replace(":id", "[^/]+")}$`).test(key),
      );
      const hit = exact || pattern?.[1];
      return hit ? hit(path, opts) : response({ error: `no mock for ${key}` }, 404);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = async () => {
  render(<GBPManagement />);
  await screen.findByRole("button", { name: /Fixture Bradenton/ });
};

describe("plainGbpValue", () => {
  it("shows a photo count and plain hours, and leaves everything else as it came", () => {
    expect(plainGbpValue("photos", JSON.stringify([{ name: "places/example", widthPx: 1 }]))).toBe("1 photo");
    expect(plainGbpValue("regular_hours", JSON.stringify({ monday: { open: "08:00", close: "17:30" } }))).toBe("Mon 8:00 AM to 5:30 PM");
    const odd = JSON.stringify({ monday: { open: "00:00", close: null } });
    expect(plainGbpValue("regular_hours", odd)).toBe(odd);
    expect(plainGbpValue("photos", null)).toBeNull();
    expect(plainGbpValue("website_url", "https://example.com")).toBe("https://example.com");
  });
});

describe("Google profile workspace", () => {
  it("saving a non-first location keeps it selected with its refreshed data", async () => {
    routes["PUT /admin/gbp/locations/:id"] = () => response({ location: {} });
    await open();
    fireEvent.click(screen.getByRole("button", { name: /Fixture Bradenton/ }));
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    const name = await screen.findByLabelText("Business Name");
    expect(name).toHaveValue("Fixture Bradenton");

    routes["GET /admin/gbp/locations"] = () =>
      response({
        locations: [
          location("sarasota", "Fixture Sarasota"),
          location("bradenton", "Fixture Bradenton Saved"),
        ],
      });
    fireEvent.change(name, { target: { value: "Fixture Bradenton Saved" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Business Name")).toHaveValue("Fixture Bradenton Saved"),
    );
    expect(calls.find((c) => c.method === "PUT").path).toBe("/admin/gbp/locations/bradenton");
    expect(screen.getByRole("button", { name: /Fixture Bradenton Saved/, pressed: true })).toHaveClass("ui-btn-primary");
  }, 15000);

  it("offers no push to Google; Overview and Profile say where to edit the live listing", async () => {
    await open();
    expect(screen.queryByRole("button", { name: /Push to Google/ })).toBeNull();
    expect(screen.getByText(/To change the live listing, edit it in Google Business Profile/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    await screen.findByLabelText("Business Name");
    expect(screen.queryByRole("button", { name: /Push to Google/ })).toBeNull();
    expect(screen.getByText(/To change the live listing, edit it in Google Business Profile/)).toBeInTheDocument();
    expect(calls.some((c) => c.path.endsWith("/push"))).toBe(false);
  });

  it("removing the last special-hours date saves an empty list", async () => {
    routes["GET /admin/gbp/locations"] = () =>
      response({
        locations: [
          location("sarasota", "Fixture Sarasota", {
            special_hours: [{ date: "2026-12-25", closed: true }],
          }),
        ],
      });
    routes["PUT /admin/gbp/locations/:id/hours"] = () => response({ location: {} });
    routes["PUT /admin/gbp/locations/:id/special-hours"] = () => response({ location: {} });
    render(<GBPManagement />);
    await screen.findByRole("button", { name: /Fixture Sarasota/ });
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    fireEvent.click(screen.getByRole("button", { name: "Hours" }));
    fireEvent.click(await screen.findByRole("button", { name: "×" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Hours" }));
    await waitFor(() =>
      expect(calls.find((c) => c.path.endsWith("/special-hours"))?.body).toEqual({ specialHours: [] }),
    );
  }, 15000);

  it("a History filter never hides pending decisions from the Queue", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Updates" }));
    expect(await screen.findByText("Pending Updates (1)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(await screen.findByRole("button", { name: "approved" }));
    await waitFor(() =>
      expect(calls.some((c) => c.path.includes("status=approved"))).toBe(true),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Queue/ }));
    expect(await screen.findByText("Pending Updates (1)")).toBeInTheDocument();
    expect(screen.queryByText("All changes have been reviewed")).toBeNull();
  });

  it("a History filter whose read fails shows the failure, not the last filter's rows", async () => {
    routes["GET /admin/gbp/updates"] = (url) =>
      url.includes("status=approved")
        ? response({ error: "down" }, 503)
        : response({ updates: [PENDING] });
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "History" }));
    expect(await screen.findByText("Business Name")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "approved" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the change history: HTTP 503");
    expect(screen.queryByText("Business Name")).toBeNull();
  });

  it("with only the Places fallback, profile saves stay off so unread values are never blanked", async () => {
    routes["GET /admin/gbp/locations"] = () => response({ error: "down" }, 503);
    routes["GET /admin/reviews/gbp-locations"] = () =>
      response({ locations: [{ id: "sarasota", name: "Fixture Sarasota", placeId: "fixture-place" }] });
    render(<GBPManagement />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Showing Places data only");
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    expect(await screen.findByRole("button", { name: "Save Changes" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Hours" }));
    expect(await screen.findByRole("button", { name: "Save Hours" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Services" }));
    expect(await screen.findByRole("button", { name: "Save Services" })).toBeDisabled();
    expect(screen.getByText(/The saved profile could not be loaded, so saving is off/)).toBeInTheDocument();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);

    // A Retry where both reads fail keeps the Places list, so saves stay off.
    routes["GET /admin/reviews/gbp-locations"] = () => response({ error: "down" }, 503);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(calls.filter((c) => c.path === "/admin/reviews/gbp-locations")).toHaveLength(2),
    );
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Showing Places data only"));
    expect(screen.getByRole("button", { name: "Save Services" })).toBeDisabled();
  });

  it("Sync All reports the locations that failed", async () => {
    routes["POST /admin/gbp/locations/:id/sync"] = () => response({ error: "down" }, 503);
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Sync All" }));
    expect(
      await screen.findByText("Sync failed for every location: Fixture Sarasota, Fixture Bradenton"),
    ).toBeInTheDocument();
  });

  it("failed reads show an error, never an empty or default state", async () => {
    routes["GET /admin/gbp/locations"] = () => response({ error: "down" }, 503);
    routes["GET /admin/reviews/gbp-locations"] = () => response({ error: "down" }, 503);
    render(<GBPManagement />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load locations: HTTP 503");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    // Nothing to sync: it says so instead of reporting "All 0 locations synced".
    fireEvent.click(screen.getByRole("button", { name: "Sync All" }));
    expect(await screen.findByText("No locations to sync")).toBeInTheDocument();
    expect(calls.some((c) => c.path.endsWith("/sync"))).toBe(false);
  });

  it("with only the Places fallback, the Google listing links still name the location's Place ID", async () => {
    routes["GET /admin/gbp/locations"] = () => response({ error: "down" }, 503);
    routes["GET /admin/reviews/gbp-locations"] = () =>
      response({ locations: [{ id: "sarasota", name: "Fixture Sarasota", placeId: "fixture-place" }] });
    render(<GBPManagement />);
    const listing = await screen.findByRole("link", { name: "Open Google Business" });
    expect(listing).toHaveAttribute("href", "https://business.google.com/dashboard/l/fixture-place");
    expect(screen.getByRole("link", { name: "Create Google Post" }).getAttribute("href")).not.toContain("undefined");
  });

  it("a failed pending read is not shown as all reviewed", async () => {
    routes["GET /admin/gbp/updates"] = () => response({ error: "down" }, 503);
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Updates" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load pending updates: HTTP 503");
    expect(screen.queryByText("All changes have been reviewed")).toBeNull();
  });

  it("alert preferences cannot be saved until they were read", async () => {
    routes["GET /admin/gbp/notifications"] = () => response({ error: "down" }, 503);
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Alerts" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the saved preferences: HTTP 503: down");
    expect(screen.getByRole("button", { name: "Save Preferences" })).toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent(/Preferences only.*automatic email delivery is not yet active/);
    expect(calls.some((c) => c.method === "PUT" && c.path === "/admin/gbp/notifications")).toBe(false);
  });

  it("resets BusinessInfoTab, HoursTab, and ServicesTab cleanly when switching to a location with missing gbp fields", async () => {
    routes["GET /admin/gbp/locations"] = () =>
      response({
        locations: [
          location("sarasota", "Fixture Sarasota", {
            business_name: "Waves Sarasota",
            description: "Sarasota-only description",
            website_url: "https://example.invalid/srq",
            store_code: "SRQ-1",
            regular_hours: JSON.stringify({ monday: { open: "09:30", close: "18:30" } }),
            special_hours: JSON.stringify([{ date: "2026-12-25", closed: true }]),
            services: JSON.stringify(["Ant Control", "Mosquito Barrier"]),
          }),
          {
            id: "bradenton",
            name: "Fixture Bradenton",
            hasCredentials: true,
            pendingUpdates: 0,
            gbp: null,
          },
        ],
      });
    routes["GET /admin/gbp/services/suggestions"] = () => response({ services: [] });

    await open();
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    expect(await screen.findByLabelText("Description")).toHaveValue("Sarasota-only description");
    expect(screen.getByLabelText("Store Code")).toHaveValue("SRQ-1");

    // Switch to Bradenton (gbp: null) -> Profile Info resets instead of keeping Sarasota's fields.
    fireEvent.click(screen.getByRole("button", { name: /Fixture Bradenton/ }));
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    expect(await screen.findByLabelText("Description")).toHaveValue("");
    expect(screen.getByLabelText("Store Code")).toHaveValue("");
    expect(screen.getByLabelText("Business Name")).toHaveValue("Fixture Bradenton");

    // Switch back to Sarasota, visit Hours, then switch to Bradenton -> Hours & Special Hours reset.
    fireEvent.click(screen.getByRole("button", { name: /Fixture Sarasota/ }));
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    fireEvent.click(screen.getByRole("button", { name: "Hours" }));
    expect(await screen.findByDisplayValue("2026-12-25")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Fixture Bradenton/ }));
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    fireEvent.click(screen.getByRole("button", { name: "Hours" }));
    expect(await screen.findByText(/No special hours set/)).toBeInTheDocument();

    // Visit Services on Sarasota, then switch to Bradenton -> Services reset.
    fireEvent.click(screen.getByRole("button", { name: /Fixture Sarasota/ }));
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    fireEvent.click(screen.getByRole("button", { name: "Services" }));
    expect(await screen.findByText("Ant Control")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Fixture Bradenton/ }));
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    fireEvent.click(screen.getByRole("button", { name: "Services" }));
    expect(await screen.findByText("No services listed yet")).toBeInTheDocument();
    expect(screen.queryByText("Ant Control")).toBeNull();
  }, 15000);

  it("handles malformed JSON fields without crashing and omits external Google links when googlePlaceId is absent", async () => {
    routes["GET /admin/gbp/locations"] = () =>
      response({
        locations: [
          {
            id: "sarasota",
            name: "Fixture Sarasota",
            hasCredentials: true,
            pendingUpdates: 0,
            googlePlaceId: null,
            gbp: {
              business_name: "Fixture Sarasota",
              hide_address: true,
              service_areas: "{not-valid-json",
              regular_hours: "{bad-json",
              special_hours: "[bad-json",
              services: "not-json",
              photos: "{bad-photos",
            },
          },
        ],
      });
    routes["GET /admin/gbp/services/suggestions"] = () => response({ services: [] });

    render(<GBPManagement />);
    await screen.findByText("Profile Summary");
    // External links with undefined place ID are hidden.
    expect(screen.queryByRole("link", { name: "Open Google Business" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Create Google Post" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    fireEvent.click(screen.getByRole("button", { name: "Hours" }));
    expect(await screen.findByText(/No special hours set/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Services" }));
    expect(await screen.findByText("No services listed yet")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Photos" }));
    expect(await screen.findByText("No photos found")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Manage on Google" })).toBeNull();
  });

  it("BulkEditTab enforces degraded lockout, resets value on field change, and requires confirmation before bulk POST", async () => {
    // 1. Degraded Places fallback disables BulkEditTab apply.
    routes["GET /admin/gbp/locations"] = () => response({ error: "gbp offline" }, 503);
    routes["GET /admin/reviews/gbp-locations"] = () =>
      response({ locations: [{ id: "sarasota", name: "Fixture Sarasota", placeId: "p-1" }] });
    render(<GBPManagement />);
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Updates" }));
    fireEvent.click(screen.getByRole("button", { name: "Bulk" }));
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    expect(screen.getByRole("button", { name: /Apply to 1 Location/ })).toBeDisabled();
    expect(screen.getByText(/The saved profile could not be loaded, so saving is off/)).toBeInTheDocument();

    // 2. Normal mode: changing field resets value and confirmation dialog gates the bulk POST.
    cleanup();
    calls = [];
    routes["GET /admin/gbp/locations"] = () =>
      response({
        locations: [
          location("sarasota", "Fixture Sarasota"),
          location("bradenton", "Fixture Bradenton"),
        ],
      });
    routes["POST /admin/gbp/locations/bulk-edit"] = () => response({ success: true });
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Updates" }));
    fireEvent.click(screen.getByRole("button", { name: "Bulk" }));
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    fireEvent.change(screen.getByLabelText("Field to Edit"), { target: { value: "phone" } });
    fireEvent.change(screen.getByLabelText("New Value"), { target: { value: "9415550117" } });
    expect(screen.getByLabelText("New Value")).toHaveValue("9415550117");

    // Switching field to hide_address resets value to "false", then switching to website_url resets to "".
    fireEvent.change(screen.getByLabelText("Field to Edit"), { target: { value: "hide_address" } });
    expect(screen.getByLabelText("New Value")).toHaveValue("false");
    fireEvent.change(screen.getByLabelText("Field to Edit"), { target: { value: "phone" } });
    expect(screen.getByLabelText("New Value")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("New Value"), { target: { value: "9415550117" } });

    fireEvent.click(screen.getByRole("button", { name: "Apply to 2 Location(s)" }));
    expect(calls.some((c) => c.path === "/admin/gbp/locations/bulk-edit")).toBe(false);
    const dialog = await screen.findByRole("dialog", { name: "Confirm bulk edit" });
    expect(dialog).toHaveTextContent("Fixture Sarasota, Fixture Bradenton");
    expect(dialog).toHaveTextContent("9415550117");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm Bulk Edit" }));

    await waitFor(() =>
      expect(calls.some((c) => c.path === "/admin/gbp/locations/bulk-edit")).toBe(true),
    );
    expect(calls.find((c) => c.path === "/admin/gbp/locations/bulk-edit").body).toEqual({
      locationIds: ["sarasota", "bradenton"],
      field: "phone",
      value: "9415550117",
    });
  }, 15000);

  it("UpdateQueueTab guards per-item Approve/Reject busy state and preserves selection when bulk-reject fails; ChangeHistoryTab wraps table in overflow-x-auto", async () => {
    let resolveApprove;
    routes["POST /admin/gbp/updates/:id/approve"] = () =>
      new Promise((resolve) => {
        resolveApprove = () => resolve(response({ success: true }));
      });
    routes["POST /admin/gbp/updates/bulk-reject"] = () =>
      response({ error: "reject rejected" }, 500);

    await open();
    fireEvent.click(screen.getByRole("button", { name: "Updates" }));
    const approveBtn = await screen.findByRole("button", { name: "Approve" });
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    expect(calls.filter((c) => c.path.endsWith("/approve"))).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Approving..." })).toBeDisabled();
    resolveApprove();
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());

    // Select item and fail bulk-reject -> selection is NOT cleared until bulk-reject succeeds.
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Reject Selected (1)" }));
    expect(await screen.findByText(/Bulk reject failed: HTTP 500: reject rejected/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject Selected (1)" })).toBeInTheDocument();

    // ChangeHistoryTab table is wrapped in overflow-x-auto.
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    const table = await screen.findByRole("table");
    expect(table.parentElement).toHaveClass("overflow-x-auto");
  });
});
