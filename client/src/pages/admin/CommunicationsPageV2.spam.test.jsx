// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

// Blocking a number is owner-only (2026-10-02): smsIsAdminRole reads the
// server-verified role via useOutletContext. `mockRole` flips it per test.
let mockRole = "admin";
vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual("react-router-dom");
  return { ...actual, useOutletContext: () => ({ user: { role: mockRole } }) };
});

import { SmsTab } from "./CommunicationsPageV2";

const line = "+19415550199";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); mockRole = "admin"; });

it.each([
  ["+442079460958", "+12079460958"],
  ["+12079460958", "+442079460958"],
])("blocking %s preserves the unrelated %s thread and counts", async (blocked, ordinary) => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const messages = [
    { id: "blocked", from: blocked, to: line, channel: "sms", direction: "inbound", body: "Blocked vendor pitch", createdAt: "2024-01-01T12:00:00Z" },
    { id: "ordinary", from: ordinary, to: line, channel: "sms", direction: "inbound", body: "Please quote pest control", createdAt: "2024-01-01T12:01:00Z" },
  ];
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = new URL(String(url), "http://localhost").pathname;
    const data = path.endsWith("/log") ? { messages }
      : path.endsWith("/blocked-numbers") ? { numbers: [{ number: blocked }] }
      : {};
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  render(<SmsTab active />, { wrapper: MemoryRouter });
  expect(await screen.findByText("Please quote pest control")).toBeInTheDocument();
  expect(screen.queryByText("Blocked vendor pitch")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", { name: "Unanswered" }));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes("needsResponse"))).toBe(true));
  expect(await screen.findByText("Please quote pest control")).toBeInTheDocument();
  expect(screen.queryByText("Blocked vendor pitch")).not.toBeInTheDocument();
});

it("silent_voicemail voice-only blocks do not hide SMS threads in the inbox", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const junkCaller = "+19415550177";
  const messages = [
    { id: "sv1", from: junkCaller, to: line, channel: "sms", direction: "inbound", body: "Text after voice junk tag", createdAt: "2024-01-01T12:00:00Z" },
  ];
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = new URL(String(url), "http://localhost").pathname;
    const data = path.endsWith("/log") ? { messages }
      : path.endsWith("/blocked-numbers") ? { numbers: [{ number: junkCaller, blockType: "silent_voicemail" }] }
      : {};
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  render(<SmsTab active />, { wrapper: MemoryRouter });
  expect(await screen.findByText("Text after voice junk tag")).toBeInTheDocument();
});

// codex #4213 P2: Mark spam is a sender action. A thread the office started
// by texting an unlinked number has nothing inbound, so blocking it would
// reject a recipient who never sent anything.
it("does not offer Mark spam on an outbound-only thread", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const messages = [
    { id: "out1", conversationId: "conv-out", from: line, to: "+15557650001", channel: "sms", direction: "outbound", body: "Following up on your quote", createdAt: "2024-01-01T12:00:00Z", isRead: true },
    { id: "in1", conversationId: "conv-in", from: "+15557650002", to: line, channel: "sms", direction: "inbound", body: "Unsolicited pitch", createdAt: "2024-01-01T12:01:00Z", isRead: false },
  ];
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = new URL(String(url), "http://localhost").pathname;
    const data = path.endsWith("/log") ? { messages } : path.endsWith("/blocked-numbers") ? { numbers: [] } : {};
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  render(<SmsTab active />, { wrapper: MemoryRouter });
  fireEvent.click(await screen.findByText("Following up on your quote"));
  expect(await screen.findByRole("button", { name: /Back/ })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Mark spam/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Back/ }));
  fireEvent.click(await screen.findByText("Unsolicited pitch"));
  expect(await screen.findByRole("button", { name: /Mark spam/ })).toBeInTheDocument();
});

// Owner 2026-10-02: only an admin blocks a number. A technician still reads
// the thread; the Mark spam button is not offered (the server would 403).
it("does not offer Mark spam to a technician", async () => {
  mockRole = "technician";
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const spammer = "+15557654321";
  const messages = [
    { id: "m1", conversationId: "conv1", from: spammer, to: line, channel: "sms", direction: "inbound", body: "Unsolicited pitch", createdAt: "2024-01-01T12:00:00Z", isRead: false },
  ];
  const fetchMock = vi.fn(async (url) => {
    const path = new URL(String(url), "http://localhost").pathname;
    const data = path.endsWith("/log") ? { messages } : path.endsWith("/blocked-numbers") ? { numbers: [] } : {};
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<SmsTab active />, { wrapper: MemoryRouter });
  fireEvent.click(await screen.findByText("Unsolicited pitch"));
  expect(await screen.findByRole("button", { name: /Back/ })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Mark spam/ })).not.toBeInTheDocument();
  expect(fetchMock.mock.calls.some(([, o]) => o?.method === "POST" && String(o?.body || "").includes(spammer))).toBe(false);
});
