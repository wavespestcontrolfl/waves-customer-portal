// @vitest-environment jsdom
// Technician allow-list (owner 2026-10-02): a technician keeps SMS and
// Promises in Communications. Automations (notification-events) and Triage are
// owner-only, and there is no call bridge ("Call back") for a technician.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

import CommunicationsPageV2 from "./CommunicationsPageV2";

const line = "+19415550199";
const MESSAGES = [
  { id: "m1", conversationId: "conv1", from: "+15557654321", to: line, channel: "sms", direction: "inbound", body: "Synthetic customer text", createdAt: "2024-01-01T12:00:00Z", isRead: false },
];

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = new URL(String(url), "http://localhost").pathname;
    if (path.endsWith("/email/oauth/status")) return Response.json({ connected: true });
    const data = path.endsWith("/log") ? { messages: MESSAGES } : path.endsWith("/blocked-numbers") ? { numbers: [] } : {};
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.pushState({}, "", "/");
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

describe("Communications tabs by role", () => {
  it("hides Automations and Triage from a technician, who keeps SMS and Emergency primary and Promises inside More", async () => {
    mount("technician");
    await screen.findByText("Synthetic customer text");
    expect(screen.getByRole("button", { name: /^SMS/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Emergency/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Calls/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Email/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    expect(screen.queryByRole("menuitem", { name: /Automations/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /Triage/ })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Promises/ })).toBeInTheDocument();
  });

  it("opens #tab=emergency directly without loading or marking SMS read, and keeps an SMS draft across tab switches", async () => {
    mount("technician", "/admin/communications?phone=%2B19415550123&thread=conv1#tab=emergency");
    expect(await screen.findByRole("link", { name: "Call 911" })).toBeInTheDocument();
    const urls = fetch.mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes("/admin/communications/log"))).toBe(false);
    expect(urls.some((url) => url.includes("/messages/read"))).toBe(false);

    // Switch to SMS, type a draft, switch to Emergency and back — draft stays intact and unsent.
    fireEvent.click(screen.getByRole("button", { name: /^SMS/ }));
    const box = await screen.findByRole("textbox", { name: "Text message" });
    fireEvent.change(box, { target: { value: "Draft stays safe" } });
    fireEvent.click(screen.getByRole("button", { name: /^Emergency/ }));
    expect(await screen.findByRole("link", { name: /Poison Control/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^SMS/ }));
    expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Draft stays safe");
    const postSms = fetch.mock.calls.some(([url, opts]) => String(url).endsWith("/communications/sms") && opts?.method === "POST");
    expect(postSms).toBe(false);
  });

  it("resolves a technician's #tab=events / #tab=triage deep link to SMS without fetching either route", async () => {
    mount("technician", "/admin/communications#tab=triage");
    await screen.findByText("Synthetic customer text");
    cleanup();
    mount("technician", "/admin/communications#tab=events");
    await screen.findByText("Synthetic customer text");
    const urls = fetch.mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes("/admin/triage"))).toBe(false);
    expect(urls.some((url) => url.includes("/admin/notification-events"))).toBe(false);
  });

  it("shows SMS, Calls, Email + More for an admin, hiding Triage and removing Coach and Notifications", async () => {
    mount("admin");
    await screen.findByText("Synthetic customer text");
    expect(screen.getByRole("button", { name: /^SMS/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Calls/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Email/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^More/ }));
    expect(screen.getByRole("menuitem", { name: /Emergency/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Automations/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Promises/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /Triage/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /Coach/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /Notifications/ })).not.toBeInTheDocument();
  });
});

describe("Activity counts", () => {
  const statsRequested = () => fetch.mock.calls.some(([url]) => String(url).includes("/admin/communications/stats"));

  it("are never requested or shown for a technician (the server answers 403), so no counts error appears", async () => {
    mount("technician");
    await screen.findByText("Synthetic customer text");
    expect(statsRequested()).toBe(false);
    expect(screen.queryByText("Sent This Month")).not.toBeInTheDocument();
    expect(screen.queryByText(/Activity counts are unavailable/)).not.toBeInTheDocument();
  });

  it("load for an admin", async () => {
    mount("admin");
    await screen.findByText("Synthetic customer text");
    expect(statsRequested()).toBe(true);
    expect(await screen.findByText("Sent This Month")).toBeInTheDocument();
  });
});

describe("Call back in a text thread", () => {
  async function openThread(role) {
    mount(role);
    fireEvent.click(await screen.findByText("Synthetic customer text"));
    expect(await screen.findByRole("button", { name: /Back/ })).toBeInTheDocument();
  }

  it("is not offered to a technician", async () => {
    await openThread("technician");
    expect(screen.queryByRole("button", { name: /Call back/ })).not.toBeInTheDocument();
  });

  it("is offered to an admin", async () => {
    await openThread("admin");
    expect(screen.getByRole("button", { name: /Call back/ })).toBeInTheDocument();
  });
});

it("keeps only the current mobile action above the tabs and preserves the text draft", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  mount("admin", "/admin/communications#tab=sms");
  const button = (name) => screen.getByRole("button", { name });
  const aboveTabs = async (name) => {
    const action = await screen.findByRole("button", { name }, { timeout: 10000 });
    const nav = screen.getByRole("navigation", { name: "Communications section" });
    expect(action.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    return action;
  };

  fireEvent.click(await aboveTabs("New text"));
  fireEvent.change(screen.getByPlaceholderText("Search by name or enter phone number…"), {
    target: { value: "9415550100" },
  });
  const body = screen.getByRole("textbox", { name: "Text message" });
  fireEvent.change(body, { target: { value: "Synthetic draft" } });
  fireEvent.click(button(/^Calls/));
  const dial = await aboveTabs("Make a Call");
  expect(screen.queryByRole("button", { name: "View composer" })).toBeNull();
  expect(dial).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(dial);
  expect(document.getElementById(dial.getAttribute("aria-controls")).closest("details")).toHaveAttribute("open");

  fireEvent.click(button(/^Email/));
  await aboveTabs("New email");
  expect(screen.queryByRole("button", { name: "Make a Call" })).toBeNull();
  fireEvent.click(button(/^SMS/));
  await aboveTabs("View composer");
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Synthetic draft");
}, 30000);
