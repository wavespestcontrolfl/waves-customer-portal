// @vitest-environment jsdom
// Technician allow-list (owner 2026-10-02): a technician keeps SMS and
// Promises in Communications. Automations (notification-events) and Triage are
// owner-only, and there is no call bridge ("Call") for a technician.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

import CommunicationsPageV2 from "./CommunicationsPageV2";
import { customerLinkRows } from "../../lib/customerComposerLinks";
import { codeTitle } from "../../lib/quickLinkCodes";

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

function mount(role, entry = "/admin/communications", extra = {}) {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<Outlet context={{ user: { id: `${role}-1`, role, ...extra } }} />}>
          <Route path="/admin/communications" element={<CommunicationsPageV2 />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const sections = () => within(screen.getByRole("navigation", { name: "Messages section" }))
  .getAllByRole("button").map((button) => button.textContent.trim());

const TEXTS = "/admin/communications#tab=sms";

describe("Communications tabs by role", () => {
  it("gives a technician two direct tabs: Texts and Promises", async () => {
    mount("technician");
    await screen.findByText("Synthetic customer text");
    expect(sections()).toEqual(["Texts", "Promises"]);
  });

  // Can use office messages (owner 2026-12-22): the office's tabs and actions, without what stays with an admin.
  describe("a technician who may use office messages", () => {
    const office = { canUseOfficeMessages: true };
    const asked = () => fetch.mock.calls.map(([url]) => String(url));

    it("opens on Texts, with Calls, and Done on a thread that waits", async () => {
      const waiting = [{ ...MESSAGES[0], createdAt: new Date(Date.now() - 3600000).toISOString(), responseNeedsResponse: true }];
      const base = fetch;
      vi.stubGlobal("fetch", vi.fn((url, init) => (String(url).includes("/communications/log") ? Promise.resolve(Response.json({ messages: waiting })) : base(url, init))));
      mount("technician", undefined, office);
      await screen.findByText("Synthetic customer text");
      expect(sections()).toEqual(["Texts", "Calls", "Promises"]);
      expect(screen.getByRole("button", { name: /^Mark .* done$/ })).toBeInTheDocument();
      cleanup();
      mount("technician");
      await screen.findByText("Synthetic customer text");
      expect(screen.queryByRole("button", { name: /^Mark .* done$/ })).not.toBeInTheDocument();
    });

    it("opens the call list with Call and Text, and asks for no routing, pipeline or processing", async () => {
      const call = { id: "c1", direction: "inbound", from_phone: "+15557654321", to_phone: line, answered_by: "human", duration_seconds: 60, twilio_call_sid: "CA1",
        processing_status: "processed", created_at: "2024-01-01T12:00:00Z" };
      // What the server leaves out for a technician (tech-messages-postgres.test.js).
      const { twilio_call_sid: _sid, ...techCall } = call;
      let shown = techCall;
      const base = fetch;
      vi.stubGlobal("fetch", vi.fn((url, init) => (String(url).includes("/ai/admin/calls") ? Promise.resolve(Response.json({ calls: [shown] })) : base(url, init))));
      mount("technician", "/admin/communications#tab=calls", office);
      expect(within(await screen.findByRole("group", { name: /^Actions for/ })).getAllByRole("button").map((button) => button.textContent)).toEqual(["Call", "Done", "Text"]);
      for (const name of ["Lead", "Process", "Reprocess"]) expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
      expect(screen.queryByText("Call analytics & pipeline")).not.toBeInTheDocument();
      expect(asked().some((url) => /call-recordings\/stats/.test(url))).toBe(false);
      cleanup();
      shown = call;
      mount("admin", "/admin/communications#tab=calls");
      expect(await screen.findByRole("button", { name: "Reprocess" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Lead" })).toBeInTheDocument();
    });

    it("sends a closed tab's link, and the old Queue's and Needs you's, to Texts", async () => {
      for (const tab of ["email", "templates", "call_routing", "triage", "queue", "need"]) {
        mount("technician", `/admin/communications#tab=${tab}`, office);
        expect(await screen.findByRole("button", { name: "Texts", current: "page" })).toBeInTheDocument();
        cleanup();
      }
      expect(asked().some((url) => /\/admin\/(email|sms-templates|triage)/.test(url))).toBe(false);
    });

    it("shows a customer off their route by name, with no profile link", async () => {
      const row = { ...MESSAGES[0], customerId: "cust-1", customerName: "Riley Offroute" };
      const base = fetch;
      const log = (messages) => vi.stubGlobal("fetch", vi.fn((url, init) => (String(url).includes("/communications/log") ? Promise.resolve(Response.json({ messages })) : base(url, init))));
      log([{ ...row, profileClosed: true }]);
      mount("technician", TEXTS, office);
      expect(await screen.findByText("Riley Offroute")).not.toHaveAttribute("title", "Open customer profile");
      cleanup();
      log([row]);
      mount("technician", TEXTS, office);
      expect(await screen.findByText("Riley Offroute")).toHaveAttribute("title", "Open customer profile");
    });
  });

  it("opens an old #tab=emergency link without loading or marking SMS read, and keeps an SMS draft across tab switches", async () => {
    mount("technician", "/admin/communications?phone=%2B19415550123&thread=conv1#tab=emergency");
    expect(await screen.findByRole("link", { name: "Call 911" })).toBeInTheDocument();
    const urls = fetch.mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes("/admin/communications/log"))).toBe(false);
    expect(urls.some((url) => url.includes("/messages/read"))).toBe(false);

    // Switch to SMS, type a draft, open the emergency numbers from Quick Links and close them: the draft stays, unsent.
    fireEvent.click(screen.getByRole("button", { name: "Texts" }));
    const box = await screen.findByRole("textbox", { name: "Text message" });
    fireEvent.change(box, { target: { value: "Draft stays safe" } });
    fireEvent.click(screen.getByRole("button", { name: "Quick Links" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open emergency numbers" }));
    const sheet = within(screen.getByRole("dialog", { name: "Quick Links" }));
    expect(sheet.getByRole("link", { name: /Poison Control/i })).toBeInTheDocument();
    fireEvent.click(sheet.getByRole("button", { name: "Close" }));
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

  it("opens the Check filter in Calls from an old #tab=triage link, for the office", async () => {
    mount("admin", "/admin/communications#tab=triage");
    expect(await screen.findByRole("button", { name: "Check", pressed: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Calls", current: "page" })).toBeInTheDocument();
  });

  it("gives the office every section as one direct tab, with no More menu and no Triage", async () => {
    mount("admin");
    expect(await screen.findByRole("button", { name: "Texts", current: "page" })).toBeInTheDocument();
    expect(sections()).toEqual(["Texts", "Calls", "Promises", "Email", "Templates", "Routing"]);
    expect(screen.queryByRole("button", { name: /^More/ })).not.toBeInTheDocument();
  });
});

describe("customer rows in Quick Links by role", () => {
  const all = { recipient: "+15557654321", customerId: "c1", techTexts: true, receiptLinks: true, consultationLinks: true };
  const made = (more) => customerLinkRows({ ...all, ...more }).filter((row) => row.dynamic);
  const PRICE = ["estimate", "receipt", "statement", "contract", "card_request"];

  it("a technician has the office's rows while texting is on; pages with prices have no code, so they go with it", () => {
    const keys = (more) => made(more).map((row) => row.key);
    expect(keys({ isAdmin: false })).toEqual(keys({ isAdmin: true }));
    expect(keys({ isAdmin: false, techTexts: false })).toEqual(keys({ isAdmin: true }).filter((key) => !PRICE.includes(key)));
    expect(made({ isAdmin: true }).filter((row) => row.noCode).map((row) => row.key).sort()).toEqual([...PRICE].sort());
  });

  it("every row with a code has words for the customer to read above it", () => {
    for (const row of made({ isAdmin: true }).filter((r) => !r.noCode)) expect(codeTitle(row)).not.toBe(row.name);
  });

  it("texting off: a technician's rows are codes only; the office's never are", () => {
    expect(made({ isAdmin: false, techTexts: false }).every((row) => row.codeOnly)).toBe(true);
    expect(made({ isAdmin: false }).some((row) => row.codeOnly)).toBe(false);
    expect(made({ isAdmin: true, techTexts: false }).some((row) => row.codeOnly)).toBe(false);
  });

  it("a technician needs the customer's record, the office only a recipient", () => {
    expect(made({ isAdmin: false, customerId: null })).toEqual([]);
    expect(made({ isAdmin: true, customerId: null }).length).toBeGreaterThan(10);
    expect(made({ isAdmin: true, recipient: "" })).toEqual([]);
  });
});
