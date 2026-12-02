// @vitest-environment jsdom
// Portal tab (owner 2026-10-31): the tab always shows for the owner, with the
// open count from the one-time summary read in its label.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

import CommunicationsPageV2 from "./CommunicationsPageV2";

let summary;
let portalItems;
beforeEach(() => {
  summary = { enabled: true, count: 5 };
  portalItems = [];
  localStorage.setItem("waves_admin_token", "synthetic-token");
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = new URL(String(url), "http://localhost").pathname;
    let data = {};
    if (path.endsWith("/log")) data = { messages: [{ id: "m1", conversationId: "conv1", from: "+15557654321", to: "+19415550199", channel: "sms", direction: "inbound", body: "Synthetic customer text", createdAt: "2024-01-01T12:00:00Z", isRead: false }] };
    else if (path.endsWith("/blocked-numbers")) data = { numbers: [] };
    else if (path.endsWith("/admin/portal-inbox/summary")) data = summary;
    else if (path.endsWith("/admin/portal-inbox")) data = { enabled: true, cutoff: "2026-10-17T12:00:00.000Z", items: portalItems, olderItems: [], total: portalItems.length, older: { chats: 0, requests: 0 } };
    else if (path.endsWith("/admin/notifications/bell-1/done")) data = { success: true, updated: true };
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function mount(role, entry = "/admin/communications") {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<Outlet context={{ user: { id: `${role}-1`, role } }} />}>
          <Route path="/admin/communications" element={<CommunicationsPageV2 />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const summaryCalls = () => fetch.mock.calls.filter(([url]) => String(url).includes("/admin/portal-inbox/summary"));

const openMore = () => fireEvent.click(screen.getByRole("button", { name: /^More/ }));

describe("Communications Portal tab", () => {
  it("shows inside More with the open count in its label", async () => {
    mount("admin");
    await screen.findByText("Synthetic customer text");
    await waitFor(() => expect(summaryCalls()).toHaveLength(1));
    openMore();
    expect(await screen.findByRole("menuitem", { name: "Portal (5)" })).toBeInTheDocument();
    expect(summaryCalls()).toHaveLength(1);
  });

  it("lands on the Portal tab from a #tab=portal deep link, and the label follows the list", async () => {
    window.location.hash = "#tab=portal";
    mount("admin", "/admin/communications#tab=portal");
    expect(await screen.findByText(/Nothing open/)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "More (Portal)" })).toBeInTheDocument();
    window.location.hash = "";
  });

  it("lists a booking-not-finished item and marks it handled through the bell's own Done route", async () => {
    portalItems = [{
      kind: "booking", id: "bell-1", version: "0123456789abcdef0123456789abcdef", createdAt: "2026-10-31T15:00:00.000Z",
      customer: { id: "cust-7", firstName: "Jo", lastName: "Visitor", phone: "+19415550107", hasTexts: false },
      service: "Mosquito Control", estimateId: "est-7",
    }];
    window.location.hash = "#tab=portal";
    mount("admin", "/admin/communications#tab=portal");
    expect(await screen.findByText("Booking not finished")).toBeInTheDocument();
    expect(screen.getByText("Jo Visitor")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Mark handled" }));
    await waitFor(() => expect(screen.queryByText("Jo Visitor")).not.toBeInTheDocument());
    const done = fetch.mock.calls.find(([url]) => String(url).includes("/admin/notifications/bell-1/done"));
    expect(done[1].method).toBe("PUT");
    expect(JSON.parse(done[1].body)).toEqual({ version: "0123456789abcdef0123456789abcdef", resolution: "Handled in Communications → Portal" });
    window.location.hash = "";
  });

  it("is never requested for a technician", async () => {
    mount("technician");
    await screen.findByText("Synthetic customer text");
    expect(summaryCalls()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /^Portal/ })).not.toBeInTheDocument();
  });

  it("shows inside More with no count when the summary cannot be read", async () => {
    fetch.mockImplementation(async (url) => {
      const path = new URL(String(url), "http://localhost").pathname;
      if (path.endsWith("/admin/portal-inbox/summary")) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify(path.endsWith("/log") ? { messages: [] } : {}), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    mount("admin");
    await waitFor(() => expect(summaryCalls()).toHaveLength(1));
    openMore();
    expect(await screen.findByRole("menuitem", { name: "Portal" })).toBeInTheDocument();
  });

  it("refreshes tab badges when a mutation happens in PortalInboxTabV2", async () => {
    portalItems = [{
      kind: "booking", id: "bell-1", version: "0123456789abcdef0123456789abcdef", createdAt: "2026-10-31T15:00:00.000Z",
      customer: { id: "cust-7", firstName: "Jo", lastName: "Visitor", phone: "+19415550107", hasTexts: false },
      service: "Mosquito Control", estimateId: "est-7",
    }];
    window.location.hash = "#tab=portal";
    mount("admin", "/admin/communications#tab=portal");
    expect(await screen.findByText("Jo Visitor")).toBeInTheDocument();
    const before = summaryCalls().length;
    summary = { enabled: true, count: 0 };
    fireEvent.click(screen.getByRole("button", { name: "Mark handled" }));
    await waitFor(() => expect(summaryCalls().length).toBeGreaterThan(before));
    window.location.hash = "";
  });
});
