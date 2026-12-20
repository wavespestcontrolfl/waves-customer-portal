// @vitest-environment jsdom
// Customer-comms safety guard tests for unified Portal + Messenger inside SMS (owner 2026-12-19):
//  1. Surfaces labeled Portal requests/messages/chats & unanswered Messenger threads inside SMS "All",
//     excluding non-conversation unfinished-booking alerts from the chat list.
//  2. Enforces strict channel isolation: typing an SMS draft, replying on Messenger and replying in Portal
//     (with visible instant-text notice) never bleeds drafts across channels and calls ONLY each channel's endpoint.
//  3. Keeps technician role locked out of /admin/portal-inbox* and preserves quiet:true on Portal request Mark handled.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

import CommunicationsPageV2 from "./CommunicationsPageV2";

const PORTAL_REQ_ID = "11111111-1111-4111-8111-111111111111";
const MESSENGER_THREAD_ID = "22222222-2222-4222-8222-222222222222";
const MESSENGER_THREAD_2_ID = "33333333-3333-4333-8333-333333333333";

function installFetchMock() {
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    const path = new URL(String(url), "http://localhost").pathname;
    const method = (opts?.method || "GET").toUpperCase();
    calls.push({ path, method, body: opts?.body ? JSON.parse(opts.body) : null });

    let data = {};
    if (path.endsWith("/log")) {
      data = {
        messages: [{
          id: "sms-1",
          conversationId: "conv-sms-1",
          from: "+15551112222",
          to: "+19412975749",
          channel: "sms",
          direction: "inbound",
          customerName: "Alex Sample",
          body: "Can we move Tuesday to 2 PM?",
          createdAt: "2026-12-19T14:00:00Z",
          isRead: false,
        }],
      };
    } else if (path.endsWith("/blocked-numbers")) {
      data = { numbers: [] };
    } else if (path.endsWith("/admin/portal-inbox/summary")) {
      data = { enabled: true, count: 2 };
    } else if (path.endsWith("/admin/portal-inbox") && method === "GET") {
      data = {
        enabled: true,
        replies: true,
        answerByText: true,
        cutoff: "2026-12-05T12:00:00.000Z",
        items: [
          {
            kind: "request",
            id: PORTAL_REQ_ID,
            createdAt: "2026-12-19T15:00:00.000Z",
            subject: "Ants near pool lanai",
            description: "Please treat around the lanai screen",
            customer: { id: "cust-portal-1", firstName: "Jordan", lastName: "Example", phone: "+15553334444", hasTexts: true },
          },
          {
            kind: "booking",
            id: "bell-unfinished-1",
            version: "abc123",
            createdAt: "2026-12-19T16:00:00.000Z",
            service: "General Pest",
            estimateId: "est-99",
            customer: { id: "cust-book-1", firstName: "Left", lastName: "Checkout", phone: "+15556667777", hasTexts: false },
          },
        ],
        olderItems: [],
        total: 2,
        older: { chats: 0, requests: 0 },
      };
    } else if (path.endsWith("/admin/portal-inbox/reply") && method === "POST") {
      data = { message: { id: "pm-1" }, closed: true, notice: { text: "sent" } };
    } else if (path.endsWith(`/admin/requests/${PORTAL_REQ_ID}`) && method === "PATCH") {
      data = { request: { id: PORTAL_REQ_ID, status: "resolved" } };
    } else if (path.endsWith("/admin/messenger/summary")) {
      data = { enabled: true, unanswered: 1 };
    } else if (path.endsWith("/admin/messenger/threads") && method === "GET") {
      data = {
        enabled: true,
        hasMore: false,
        unanswered: 1,
        threads: [{
          id: MESSENGER_THREAD_ID,
          name: "Casey Demo",
          lastMessageAt: "2026-12-19T15:30:00.000Z",
          snippet: "Do you treat Parrish lawns?",
          unread: 1,
          answered: false,
          canReply: true,
        }],
      };
    } else if (path.endsWith(`/admin/messenger/threads/${MESSENGER_THREAD_ID}`) && method === "GET") {
      data = {
        enabled: true,
        thread: { id: MESSENGER_THREAD_ID, name: "Casey Demo", unread: 1, answered: false, canReply: true },
        messages: [{ id: "fb-m1", direction: "inbound", body: "Do you treat Parrish lawns?", createdAt: "2026-12-19T15:30:00.000Z" }],
      };
    } else if (path.endsWith(`/admin/messenger/threads/${MESSENGER_THREAD_2_ID}`) && method === "GET") {
      data = {
        enabled: true,
        thread: { id: MESSENGER_THREAD_2_ID, name: "Riley Followup", unread: 1, answered: false, canReply: true },
        messages: [{ id: "fb-m3", direction: "inbound", body: "Following up on termite quote", createdAt: "2026-12-19T15:45:00.000Z" }],
      };
    } else if (path.endsWith(`/admin/messenger/threads/${MESSENGER_THREAD_ID}/read`) && method === "POST") {
      data = { updated: 1 };
    } else if (path.endsWith(`/admin/messenger/threads/${MESSENGER_THREAD_2_ID}/read`) && method === "POST") {
      data = { updated: 1 };
    } else if (path.endsWith(`/admin/messenger/threads/${MESSENGER_THREAD_ID}/reply`) && method === "POST") {
      data = { sent: true, message: { id: "fb-m2" } };
    }
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  return calls;
}

function mount(role = "admin", entry = "/admin/communications") {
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

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.location.hash = "";
});

describe("Unified SMS + Portal + Messenger safety guards", () => {
  it("labels incoming Portal requests and Messenger threads inside SMS All and excludes unfinished-booking alerts", async () => {
    installFetchMock();
    mount("admin");

    expect(await screen.findByText("Can we move Tuesday to 2 PM?")).toBeInTheDocument();
    const strip = await screen.findByTestId("sms-incoming-channels");
    expect(strip).toHaveTextContent("Jordan Example");
    expect(strip).toHaveTextContent("Portal · Request");
    expect(strip).toHaveTextContent("Casey Demo");
    expect(strip).toHaveTextContent("Messenger");
    // Unfinished checkout alerts must not clutter the unified SMS incoming list.
    expect(strip).not.toHaveTextContent("Left Checkout");
  });

  it("isolates SMS drafts from Messenger and Portal replies and sends each reply only to its own channel endpoint", async () => {
    const calls = installFetchMock();
    mount("admin");

    // 1. Type an unsent SMS draft inside the SMS tab.
    const smsBox = await screen.findByRole("textbox", { name: "Text message" });
    fireEvent.change(smsBox, { target: { value: "SMS draft for Alex" } });

    // 2. Click incoming Messenger row and send a Facebook reply.
    fireEvent.click(await screen.findByTestId(`unified-messenger-row-${MESSENGER_THREAD_ID}`));
    const fbBox = await screen.findByRole("textbox", { name: "Reply on Facebook" }, { timeout: 10000 });
    expect(fbBox).toHaveValue("");
    fireEvent.change(fbBox, { target: { value: "Yes, we serve Parrish!" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      const fbPost = calls.find((c) => c.path.endsWith(`/admin/messenger/threads/${MESSENGER_THREAD_ID}/reply`) && c.method === "POST");
      expect(fbPost?.body?.text).toBe("Yes, we serve Parrish!");
    });
    expect(calls.some((c) => c.path.endsWith("/communications/sms") && c.method === "POST")).toBe(false);

    // 3. Return to All, open incoming Portal request (auto-opens reply box with instant-text notice), and reply in Portal.
    fireEvent.click(screen.getByRole("button", { name: "Back to all messages" }));
    fireEvent.click(await screen.findByTestId(`unified-portal-row-request-${PORTAL_REQ_ID}`));
    const portalBox = await screen.findByRole("textbox", { name: "Answer in the portal" }, { timeout: 10000 });
    expect(portalBox).toHaveValue("");
    expect(screen.getByTestId("portal-reply-delivery-notice")).toHaveTextContent(/We text them your answer as soon as you send it/i);
    fireEvent.change(portalBox, { target: { value: "Added lanai treatment for Tuesday." } });
    fireEvent.click(screen.getByRole("button", { name: "Send in portal" }));

    await waitFor(() => {
      const portalPost = calls.find((c) => c.path.endsWith("/admin/portal-inbox/reply") && c.method === "POST");
      expect(portalPost?.body).toMatchObject({
        kind: "request",
        id: PORTAL_REQ_ID,
        body: "Added lanai treatment for Tuesday.",
        answerByText: true,
      });
    });

    // 4. Return to SMS: unsent SMS draft is untouched and zero SMS sends fired.
    fireEvent.click(screen.getByRole("button", { name: "Back to all messages" }));
    expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("SMS draft for Alex");
    expect(calls.some((c) => c.path.endsWith("/communications/sms") && c.method === "POST")).toBe(false);
  }, 20000);

  it("blocks technicians from all /admin/portal-inbox* fetches while keeping Messenger visible", async () => {
    const calls = installFetchMock();
    mount("technician");

    expect(await screen.findByText("Can we move Tuesday to 2 PM?")).toBeInTheDocument();
    const strip = await screen.findByTestId("sms-incoming-channels");
    expect(strip).toHaveTextContent("Casey Demo");
    expect(strip).toHaveTextContent("Messenger");
    expect(strip).not.toHaveTextContent("Jordan Example");
    expect(screen.queryByRole("button", { name: /^Portal/ })).not.toBeInTheDocument();
    expect(calls.filter((c) => c.path.includes("/admin/portal-inbox"))).toHaveLength(0);
  });

  it("marks Portal requests handled with quiet: true so no unasked Resolved email sends", async () => {
    const calls = installFetchMock();
    mount("admin");

    fireEvent.click(await screen.findByTestId(`unified-portal-row-request-${PORTAL_REQ_ID}`));
    await screen.findByText("Ants near pool lanai", {}, { timeout: 10000 });
    fireEvent.click(screen.getAllByRole("button", { name: "Mark handled" })[0]);

    await waitFor(() => {
      const patch = calls.find((c) => c.path.endsWith(`/admin/requests/${PORTAL_REQ_ID}`) && c.method === "PATCH");
      expect(patch?.body).toEqual({ status: "resolved", quiet: true });
    });
  }, 20000);

  it("opens a second Messenger thread via bell hashchange after opening one from the unified strip", async () => {
    installFetchMock();
    mount("admin");

    fireEvent.click(await screen.findByTestId(`unified-messenger-row-${MESSENGER_THREAD_ID}`));
    expect(await screen.findByTestId("messenger-message-fb-m1", {}, { timeout: 10000 })).toHaveTextContent("Do you treat Parrish lawns?");

    window.location.hash = `#tab=messenger&thread=${MESSENGER_THREAD_2_ID}`;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(await screen.findByTestId("messenger-message-fb-m3", {}, { timeout: 10000 })).toHaveTextContent("Following up on termite quote");
  }, 20000);

  it("follows Messenger cursor pagination when unanswered threads sit past the first page", async () => {
    const calls = [];
    const ANSWERED_TAIL_ID = "44444444-4444-4444-8444-444444444444";
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const parsed = new URL(String(url), "http://localhost");
      calls.push(parsed.pathname + parsed.search);
      let data = {};
      if (parsed.pathname.endsWith("/log")) data = { messages: [] };
      else if (parsed.pathname.endsWith("/blocked-numbers")) data = { numbers: [] };
      else if (parsed.pathname.endsWith("/admin/portal-inbox/summary")) data = { enabled: true, count: 0 };
      else if (parsed.pathname.endsWith("/admin/messenger/summary")) data = { enabled: true, unanswered: 1 };
      else if (parsed.pathname.endsWith("/admin/messenger/threads")) {
        if (!parsed.searchParams.get("before")) {
          data = {
            enabled: true,
            hasMore: true,
            unanswered: 1,
            threads: [{
              id: ANSWERED_TAIL_ID,
              name: "Already Answered",
              lastMessageAt: "2026-12-19T12:00:00.000Z",
              snippet: "Thanks!",
              unread: 0,
              answered: true,
              canReply: true,
            }],
          };
        } else {
          data = {
            enabled: true,
            hasMore: false,
            unanswered: 1,
            threads: [{
              id: MESSENGER_THREAD_2_ID,
              name: "Older Unanswered Lead",
              lastMessageAt: "2026-12-18T09:00:00.000Z",
              snippet: "Need fire ant quote",
              unread: 1,
              answered: false,
              canReply: true,
            }],
          };
        }
      }
      return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    mount("admin");
    const strip = await screen.findByTestId("sms-incoming-channels");
    expect(strip).toHaveTextContent("Older Unanswered Lead");
    expect(strip).toHaveTextContent("Need fire ant quote");
    expect(strip).not.toHaveTextContent("Already Answered");
    expect(calls.some((u) => u.includes("/admin/messenger/threads?before=2026-12-19T12%3A00%3A00.000Z&beforeId=44444444-4444-4444-8444-444444444444"))).toBe(true);
  });
});
