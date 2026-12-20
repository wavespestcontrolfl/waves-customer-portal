// @vitest-environment jsdom
// Messenger channel inside the SMS section (owner 2026-12-19 consolidation):
// Messenger moves out of More into the SMS channel bar for all staff roles,
// keeping #tab=messenger deep links working and server-scoped for technicians.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

import CommunicationsPageV2 from "./CommunicationsPageV2";

let messengerSummary;
let portalSummary;
beforeEach(() => {
  messengerSummary = { enabled: true, unanswered: 3 };
  portalSummary = { enabled: true, count: 5 };
  localStorage.setItem("waves_admin_token", "synthetic-token");
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = new URL(String(url), "http://localhost").pathname;
    let data = {};
    if (path.endsWith("/log")) data = { messages: [{ id: "m1", conversationId: "conv1", from: "+15557654321", to: "+19415550199", channel: "sms", direction: "inbound", body: "Synthetic customer text", createdAt: "2024-01-01T12:00:00Z", isRead: false }] };
    else if (path.endsWith("/blocked-numbers")) data = { numbers: [] };
    else if (path.endsWith("/admin/messenger/summary")) {
      if (messengerSummary === null) return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "Content-Type": "application/json" } });
      data = messengerSummary;
    }
    else if (path.endsWith("/admin/messenger/threads")) data = { enabled: true, threads: [] };
    else if (path.endsWith("/admin/portal-inbox/summary")) data = portalSummary;
    else if (path.endsWith("/admin/portal-inbox")) data = { enabled: true, cutoff: "2026-10-17T12:00:00.000Z", items: [], older: { chats: 0, requests: 0 } };
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.location.hash = "";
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

const summaryCalls = () => fetch.mock.calls.filter(([url]) => String(url).includes("/admin/messenger/summary"));

describe("Communications Messenger inside SMS", () => {
  it("shows Messenger with no count inside the SMS channel bar when the summary cannot be read", async () => {
    messengerSummary = null;
    mount("admin");
    await screen.findByText("Synthetic customer text");
    await waitFor(() => expect(summaryCalls()).toHaveLength(1));
    expect(await screen.findByRole("button", { name: "Messenger" })).toBeInTheDocument();
  });

  it("shows Messenger with the waiting count in the SMS channel bar, right after Portal, and not inside More", async () => {
    mount("admin");
    await screen.findByText("Synthetic customer text");
    const item = await screen.findByRole("button", { name: "Messenger (3)" });
    await waitFor(() => expect(item.previousElementSibling).toHaveTextContent("Portal (5)"));
    expect(summaryCalls()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    expect(screen.queryByRole("menuitem", { name: /^Messenger/ })).not.toBeInTheDocument();
  });

  it("drops the count from the label when nothing waits", async () => {
    messengerSummary = { enabled: true, unanswered: 0 };
    mount("admin");
    await screen.findByText("Synthetic customer text");
    expect(await screen.findByRole("button", { name: "Messenger" })).toBeInTheDocument();
  });

  it("shows for a technician inside the SMS channel bar (without Portal)", async () => {
    mount("technician");
    await screen.findByText("Synthetic customer text");
    expect(await screen.findByRole("button", { name: "Messenger (3)" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Portal/ })).not.toBeInTheDocument();
  });

  it("lands on the Messenger channel inside SMS from a #tab=messenger deep link", async () => {
    window.location.hash = "#tab=messenger";
    mount("admin", "/admin/communications#tab=messenger");
    expect(await screen.findByText("No Facebook messages yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Messenger/ })).toHaveAttribute("aria-pressed", "true");
  });
});
