// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual("react-router-dom");
  return { ...actual, useOutletContext: () => ({ user: { role: "admin" } }) };
});

import { SmsTab } from "./CommunicationsPageV2";

const CUST_ID = "11111111-1111-4111-8111-111111111111";
const LINE_PHONE = "+19415550199";
const HH_PHONE = "+19415550142";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function stubServer({ getMessages, suggestion = null }) {
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const parsed = new URL(String(url), "http://localhost");
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path: parsed.pathname, search: parsed.search, method: options.method || "GET", headers: options.headers || {}, body });
    const data = parsed.pathname.endsWith("/log")
      ? { messages: getMessages(parsed), ...(parsed.searchParams.get("phone") && suggestion ? { householdSuggestion: suggestion } : {}) }
      : parsed.pathname.endsWith("/blocked-numbers") ? { numbers: [] }
      : { ok: true, status: 200 };
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  return calls;
}

it("auto-linked household thread hides Mark spam and confirms via POST /household-link with Bearer auth", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const msg = {
    id: "m-hh-1", conversationId: "conv-1", from: HH_PHONE, to: LINE_PHONE, channel: "sms", direction: "inbound",
    body: "Can you spray Saturday?", createdAt: "2026-12-14T15:00:00Z", isRead: false,
    customerId: null, linkedCustomerId: null, customerName: "Jordan Rivera (Alex Rivera)",
    householdContact: {
      customerId: CUST_ID, customerName: "Alex Rivera", contactName: "Jordan Rivera",
      slotKind: "auto_linked_sms", slotRole: "family_member", autoLinked: true,
    },
  };
  const calls = stubServer({ getMessages: () => [msg] });
  render(<SmsTab active />, { wrapper: MemoryRouter });
  fireEvent.click(await screen.findByText("Can you spray Saturday?"));
  expect(await screen.findByText(/Auto-linked to Alex Rivera/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Mark spam/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Confirm$/ }));
  await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith("/household-link") && c.method === "POST")).toBe(true));
  const postCall = calls.find((c) => c.path.endsWith("/household-link"));
  expect(postCall.headers.Authorization).toBe("Bearer synthetic-token");
  expect(postCall.body).toEqual({
    action: "confirm", phone: HH_PHONE, customerId: CUST_ID, contactName: "Jordan Rivera",
  });
});

it("unlinked inbound thread surfaces deterministic suggestion and links via 1-tap button", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const msg = {
    id: "m-u-1", conversationId: "conv-2", from: HH_PHONE, to: LINE_PHONE, channel: "sms", direction: "inbound",
    body: "Please spray 742 Pine Harbor Loop", createdAt: "2026-12-14T16:00:00Z", isRead: false,
    customerId: null, linkedCustomerId: null, customerName: null,
  };
  const calls = stubServer({
    getMessages: () => [msg],
    suggestion: {
      customerId: CUST_ID, customerName: "Alex Rivera", address: "742 Pine Harbor Loop, Sarasota, 34202",
      matchBasis: "address_only", strongMatch: false, extractedContactName: "Jordan Rivera", hasFreeSlot: true,
    },
  });
  render(<SmsTab active />, { wrapper: MemoryRouter });
  fireEvent.click(await screen.findByText("Please spray 742 Pine Harbor Loop"));
  expect(await screen.findByText(/Matches Alex Rivera/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Link to account$/ }));
  await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith("/household-link") && c.method === "POST")).toBe(true));
  const postCall = calls.find((c) => c.path.endsWith("/household-link"));
  expect(postCall.headers.Authorization).toBe("Bearer synthetic-token");
  expect(postCall.body).toEqual({
    action: "link", phone: HH_PHONE, customerId: CUST_ID, contactName: "Jordan Rivera", role: "family_member",
  });
});

it("unlinking reconciles older retained messages so stale householdContact never resurrects", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const hc = {
    customerId: CUST_ID, customerName: "Alex Rivera", contactName: "Jordan Rivera",
    slotKind: "service_contact", slotRole: "family_member", autoLinked: false,
  };
  const olderLinked = {
    id: "m-old", conversationId: "conv-3", from: HH_PHONE, to: LINE_PHONE, channel: "sms", direction: "inbound",
    body: "Older message from last week", createdAt: "2026-12-10T10:00:00Z", isRead: true,
    customerId: null, linkedCustomerId: null, customerName: "Jordan Rivera (Alex Rivera)", householdContact: hc,
  };
  const newerLinked = {
    id: "m-new", conversationId: "conv-3", from: HH_PHONE, to: LINE_PHONE, channel: "sms", direction: "inbound",
    body: "Newest message today", createdAt: "2026-12-14T18:00:00Z", isRead: false,
    customerId: null, linkedCustomerId: null, customerName: "Jordan Rivera (Alex Rivera)", householdContact: hc,
  };
  let unlinked = false;
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const parsed = new URL(String(url), "http://localhost");
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path: parsed.pathname, method: options.method || "GET", body });
    if (parsed.pathname.endsWith("/household-link")) {
      unlinked = true;
      return new Response(JSON.stringify({ ok: true, status: 200, removed: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (parsed.pathname.endsWith("/log")) {
      // Simulate page-1 refresh returning ONLY the newer message (leaving olderLinked retained in state):
      const rows = unlinked
        ? [{ ...newerLinked, customerName: null, householdContact: null }]
        : [newerLinked, olderLinked];
      return new Response(JSON.stringify({ messages: rows }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ numbers: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));

  render(<SmsTab active />, { wrapper: MemoryRouter });
  fireEvent.click(await screen.findByText("Newest message today"));
  expect(await screen.findByText(/Household contact on Alex Rivera's account/)).toBeInTheDocument();
  const unlink = screen.getByRole("button", { name: /^Unlink$/ });
  fireEvent.click(unlink);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(calls.some((c) => c.body?.action === "unlink")).toBe(false);
  fireEvent.click(unlink);
  const question = screen.getByRole("dialog", { name: "Confirmation" });
  const { within } = await import("@testing-library/react");
  fireEvent.click(within(question).getByRole("button", { name: "Unlink" }));
  await vi.waitFor(() => expect(screen.queryByText(/Household contact on Alex Rivera's account/)).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: /Mark spam/ })).toBeInTheDocument();
  expect(calls.some((c) => c.path.endsWith("/household-link") && c.body?.action === "unlink")).toBe(true);
});

it("blocks linking a stale suggestion when a newer inbound message changed the match on the server", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  let suggestionCalls = 0;
  const msg = {
    id: "m-u-stale", conversationId: "conv-4", from: HH_PHONE, to: LINE_PHONE, channel: "sms", direction: "inbound",
    body: "Please spray 742 Pine Harbor Loop", createdAt: "2026-12-14T16:00:00Z", isRead: false,
    customerId: null, linkedCustomerId: null, customerName: null,
  };
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const parsed = new URL(String(url), "http://localhost");
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path: parsed.pathname, method: options.method || "GET", body });
    if (parsed.pathname.endsWith("/log")) {
      const isPhoneLookup = Boolean(parsed.searchParams.get("phone"));
      if (isPhoneLookup) suggestionCalls += 1;
      const suggestion = isPhoneLookup && suggestionCalls === 1
        ? { customerId: CUST_ID, customerName: "Alex Rivera", address: "742 Pine Harbor Loop", matchBasis: "address_only", strongMatch: false, extractedContactName: "Jordan Rivera", hasFreeSlot: true }
        : null;
      return new Response(JSON.stringify({ messages: [msg], ...(suggestion ? { householdSuggestion: suggestion } : {}) }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ numbers: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));

  render(<SmsTab active />, { wrapper: MemoryRouter });
  fireEvent.click(await screen.findByText("Please spray 742 Pine Harbor Loop"));
  expect(await screen.findByText(/Matches Alex Rivera/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Link to account$/ }));
  expect(await screen.findByText(/Thread changed/)).toBeInTheDocument();
  expect(suggestionCalls).toBe(2);
  expect(calls.some((c) => c.path.endsWith("/household-link"))).toBe(false);
  expect(screen.queryByRole("button", { name: /^Link to account$/ })).not.toBeInTheDocument();
});

it("resolves header name and profile customerId from the same newer household identity over historical linkedCustomerId", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const OLD_CUST_ID = "22222222-2222-4222-8222-222222222222";
  const calls = stubServer({
    getMessages: () => [
      {
        id: "m-hist-old", conversationId: "conv-5", from: HH_PHONE, to: LINE_PHONE, channel: "sms", direction: "inbound",
        body: "Old message", createdAt: "2026-12-01T10:00:00Z", isRead: true,
        customerId: null, linkedCustomerId: OLD_CUST_ID, customerName: "Old Account", householdContact: null,
      },
      {
        id: "m-hist-new", conversationId: "conv-5", from: HH_PHONE, to: LINE_PHONE, channel: "sms", direction: "inbound",
        body: "New household message", createdAt: "2026-12-14T18:00:00Z", isRead: false,
        customerId: null, linkedCustomerId: null, customerName: "Jordan Rivera (Alex Rivera)",
        householdContact: {
          customerId: CUST_ID, customerName: "Alex Rivera", contactName: "Jordan Rivera",
          slotKind: "service_contact", slotRole: "family_member", autoLinked: false,
        },
      },
    ],
  });
  render(<SmsTab active />, { wrapper: MemoryRouter });
  fireEvent.click(await screen.findByText("New household message"));
  const profileBtn = await screen.findByRole("button", { name: "Jordan Rivera (Alex Rivera)" });
  fireEvent.click(profileBtn);
  // The profile panel is a large lazy module: its first load can take over a second.
  await vi.waitFor(() => expect(calls.some((c) => c.path.includes(CUST_ID))).toBe(true), { timeout: 4000 });
  expect(calls.some((c) => c.path.includes(OLD_CUST_ID))).toBe(false);
});

it("preserves household controls when linkedCustomerId matches householdContact, and keeps current household identity when loading older history", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const OLD_CUST_ID = "22222222-2222-4222-8222-222222222222";
  const page1Msg = {
    id: "m-p1", conversationId: "conv-6", from: HH_PHONE, to: LINE_PHONE, channel: "sms", direction: "inbound",
    body: "Current household message", createdAt: "2026-12-14T18:00:00Z", isRead: false,
    customerId: null, linkedCustomerId: CUST_ID, customerName: "Jordan Rivera (Alex Rivera)",
    householdContact: {
      customerId: CUST_ID, customerName: "Alex Rivera", contactName: "Jordan Rivera",
      slotKind: "auto_linked_sms", slotRole: "family_member", autoLinked: true,
    },
  };
  const page2Msg = {
    id: "m-p2", conversationId: "conv-6", from: HH_PHONE, to: LINE_PHONE, channel: "sms", direction: "inbound",
    body: "Older history message", createdAt: "2025-05-01T10:00:00Z", isRead: true,
    customerId: OLD_CUST_ID, linkedCustomerId: OLD_CUST_ID, customerName: "Old Account", householdContact: null,
  };
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const parsed = new URL(String(url), "http://localhost");
    if (parsed.pathname.endsWith("/log")) {
      const page = parsed.searchParams.get("page");
      const data = page === "2"
        ? { messages: [page2Msg], page: 2, hasMore: false, nextPage: null }
        : { messages: [page1Msg], page: 1, hasMore: true, nextPage: 2 };
      return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ numbers: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));

  render(<SmsTab active />, { wrapper: MemoryRouter });
  fireEvent.click(await screen.findByText("Current household message"));
  expect(await screen.findByText(/Auto-linked to Alex Rivera/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^Confirm$/ })).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /Load older SMS history/i }));
  expect(await screen.findByText("Older history message")).toBeInTheDocument();
  expect(screen.getByText(/Auto-linked to Alex Rivera/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Jordan Rivera (Alex Rivera)" })).toBeInTheDocument();
});
